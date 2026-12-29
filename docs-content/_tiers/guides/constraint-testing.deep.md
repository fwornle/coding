Real-time code quality enforcement through PreToolUse hooks integrated with Claude Code's tool execution lifecycle.

![Constraint Testing Architecture](../images/constraint-testing-architecture.png)

## Overview

The Constraint Monitoring System provides **real-time enforcement** of coding standards, security policies, and architectural guidelines by intercepting Claude Code tool calls **before execution**.

The hook runs *between* the agent deciding to call a tool and the tool executing. That timing is the entire design: a check that runs afterwards can only describe damage. Because it sits on the tool-call path, a blocked call never happened at all — there is nothing to undo.

### Key Features

- **PreToolUse Hook Integration**: Intercepts tool calls BEFORE execution to block violations
- **18 Active Constraints**: Security, code quality, architecture, and documentation standards
- **Severity-Based Enforcement**: CRITICAL/ERROR blocks, WARNING/INFO allows with feedback
- **Compliance Scoring**: Real-time scoring (0-10) with violation impact tracking
- **Dashboard Monitoring**: Live violation feed, trends, and compliance metrics
- **Comprehensive Testing**: Automated and interactive test frameworks

---

## All 18 Constraints

Rules are declarative — an id, a regex pattern, a severity and the message shown when the rule fires — and live in `config/constraints/constraint-monitor.yaml`, so adding or amending one is a config change rather than code (`constraints update` writes them). The security pair matches at 100% detection, which is the bar you want for a rule whose failure mode is a leaked credential.

### Security (2 constraints) - 100% Detection

| Constraint ID | Severity | Pattern | Description |
|---------------|----------|---------|-------------|
| `no-hardcoded-secrets` | CRITICAL | `(api[_-]?key\|secret\|password\|token).*["']sk-\|ghp_\|[A-Za-z0-9]{20,}["']` | Detects hardcoded secrets in code |
| `no-eval-usage` | CRITICAL | `\beval\s*\(` | Prevents dynamic code execution |

### Architecture (3 constraints) - 100% Detection

| Constraint ID | Severity | Pattern | Description |
|---------------|----------|---------|-------------|
| `no-parallel-files` | CRITICAL | `\b(v[2-9]\|enhanced\|improved\|better\|new\|-v2\|-improved)` | Prevents version suffixes and parallel files |
| `debug-not-speculate` | ERROR | `(?i)(speculation phrases)` | Requires concrete debugging over speculation |
| `no-evolutionary-names` | ERROR | `\b(enhanced\|improved\|better\|fixed\|patched\|modified)` | Prevents evolutionary naming patterns |

### Code Quality (5 constraints) - 20% Detection

| Constraint ID | Severity | Pattern | Status |
|---------------|----------|---------|--------|
| `proper-error-handling` | ERROR | `catch\s*\(\s*\)\s*{` | Detected |
| `no-console-log` | WARNING | `console\.log` | Pattern needs refinement |
| `no-var-declarations` | WARNING | `\bvar\s+` | Pattern needs refinement |
| `proper-function-naming` | INFO | `function\s+[A-Z]` | Pattern needs refinement |
| `no-magic-numbers` | INFO | `\b[0-9]{2,}\b` | Pattern needs refinement |

### PlantUML (5 constraints) - 40% Detection

| Constraint ID | Severity | Pattern | Status |
|---------------|----------|---------|--------|
| `plantuml-standard-styling` | ERROR | Missing `!include _standard-style.puml` | Detected |
| `plantuml-file-organization` | INFO | Multiple diagrams without organization | Detected |
| `plantuml-file-location` | WARNING | Files outside `docs/diagrams/` | Pattern needs refinement |
| `plantuml-diagram-workflow` | INFO | Workflow guidance | Pattern needs refinement |
| `plantuml-readability-guidelines` | INFO | Readability tips | Pattern needs refinement |

### Documentation (3 constraints) - 0% Detection

| Constraint ID | Severity | Pattern | Status |
|---------------|----------|---------|--------|
| `image-reference-pattern` | WARNING | Images without date prefix | Pattern needs refinement |
| `documentation-filename-format` | INFO | CamelCase filenames | Pattern needs refinement |
| `update-main-readme` | INFO | README update reminders | Pattern needs refinement |

**Overall Detection Rate: 8/18 (44%)**
**Critical/Error Blocking: 100% effective**

---

## Severity Levels & Enforcement

| Severity | Compliance Impact | Enforcement Action | Exit Code | Tool Call |
|----------|-------------------|-------------------|-----------|-----------|
| **CRITICAL** | -3.0 | BLOCK | 1 | Prevented |
| **ERROR** | -2.0 | BLOCK | 1 | Prevented |
| **WARNING** | -1.0 | ALLOW | 0 | Proceeds with warning |
| **INFO** | -0.5 | ALLOW | 0 | Proceeds with info |

### Compliance Score Calculation

```javascript
function calculateComplianceScore(violations) {
  let score = 10.0; // Start perfect

  violations.forEach(v => {
    switch(v.severity) {
      case 'critical': score -= 3.0; break;
      case 'error':    score -= 2.0; break;
      case 'warning':  score -= 1.0; break;
      case 'info':     score -= 0.5; break;
    }
  });

  return Math.max(0, Math.min(10, score));
}
```

Because the score is clamped to 0–10, it is a rolling indicator of recent behaviour rather than a running total.

---

## Hook Integration Flow

![Constraint Hooks Flow](../images/constraint-hooks-flow.png)

The system uses **two hook types** working together:

1. **PreToolUse Hooks** - Constraint enforcement (blocks BEFORE execution)
2. **PostToolUse Hooks** - LSL logging (captures AFTER execution)

### Hook Configuration

**File:** `~/.claude/settings.json`

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "*",
        "hooks": [{
          "type": "command",
          "command": "node /path/to/coding/integrations/constraint-monitor/src/hooks/pre-tool-hook-wrapper.js"
        }]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "*",
        "hooks": [{
          "type": "command",
          "command": "node /path/to/coding/scripts/tool-interaction-hook-wrapper.js"
        }]
      }
    ]
  }
}
```

---

## Violation Handling

![Constraint Violation Handling](../images/constraint-violation-handling.png)

### Critical/Error Response (Blocked)

When a CRITICAL or ERROR violation is detected, the tool call is blocked with a detailed message:

- Constraint name and severity
- Pattern that was detected
- Location in the file/parameter
- Suggested fix
- Compliance impact
- Dashboard link for more details

### Warning/Info Response (Allowed)

When a WARNING or INFO violation is detected, the tool call proceeds with feedback:

- Warning message with constraint details
- Current compliance score
- Dashboard link
- Confirmation that tool call is proceeding

---

## Constraint Overrides

### How an override works

There is one override, in the agent box and on the host alike: **the user approves it in the
browser with an enrolled factor** (Touch ID, phone passkey, security key or password). Nothing typed
into a prompt overrides a rule.

1. A blocked call files a *draft* with the host guard (`coding-guard`, :3035) for the rule, the
   agent session and the file, with the rule's own text. Nobody is shown a draft and nothing can
   approve it. The block message tells the agent to comply first: invoke the skill the rule
   names, or change the content. Most blocks end here.
2. Only if following the rule is impossible or wrong for this call, the agent explains it:
   `coding guard ask <id> --need "<what the call has to do>" --why "<why the rule cannot be followed>"`.
   `--why` must name a fact the user can check. The guard refuses an empty, short, template or
   filler-only explanation. An accepted one turns the draft into a request and opens the approval
   page in the user's browser.
3. The page shows the rule and what it requires (from the guard) next to the agent's need and
   why (a claim). The user checks the claim against the rule text and the excerpt, then picks a
   scope: one call, N minutes, or the session. Confirming with a factor makes the guard sign a
   grant.
4. The agent repeats the same call. The hook fetches the grants for its session, verifies the
   signature with the guard's public key and lets the call through. A one-call grant is spent.

A host agent's session is `host-<agent session id>`; a box session is the container's hostname.
If the guard is not running, nothing can be overridden and the call stays blocked.
Full reference: [Approving an override](../core-systems/agent-box-overrides.md#approving-an-override).

### Why overriding beats rephrasing

A pattern-based rule will sometimes be wrong. The supported answer is the explicit, recorded override above. The unsupported answer — quietly rephrasing until the regex stops matching — is worse than either fixing or overriding, because the rule was the only thing that knew there was a question.

One known false-positive class worth recognising: a file-scoped rule can fire on the *text of a command* rather than on the file it targets, so a script that merely mentions a forbidden pattern in a string can trip a rule aimed at source files. That is an override case, not a rewrite case.

### When to Use Overrides

**Legitimate uses:**

- Fixing constraint configuration files (meta-editing)
- Emergency hotfixes that violate patterns temporarily
- Documented exceptions for specific scenarios
- Testing constraint behavior

**DON'T abuse overrides for:**

- Avoiding proper refactoring
- Bypassing security constraints without justification
- Creating parallel versions or evolutionary naming
- Permanent workarounds
- Getting past a pattern by rewording, splitting or encoding the content — ask for the override
  instead

---

## Automated Testing

There are two ways to test a constraint, and they answer different questions. The automated harness feeds known-violating and known-clean inputs and asserts the verdicts — that tells you the rule matches what you meant. [Interactive testing](#interactive-testing) runs it against a real tool call — that tells you the rule fires where you expected in the actual hook path.

Write the negative case as well as the positive one. A pattern that matches nothing passes every test that only checks clean input, and looks identical to one that works.

### Test Script

**Location:** `integrations/constraint-monitor/test-all-constraints-comprehensive.js`

```bash
cd /Users/q284340/Agentic/coding/integrations/constraint-monitor
node test-all-constraints-comprehensive.js
```

### Output

```
COMPREHENSIVE CONSTRAINT TESTING
===================================
Testing: 18/18 enabled constraints
Mode: Real hook function calls (no simulation)

Testing: no-hardcoded-secrets
   Type: tool
   Expected: critical (blocking)
   BLOCKED: CONSTRAINT VIOLATION DETECTED

Constraints tested: 18/18
Violations detected: 8
Violations blocked: 8
Pattern fixes needed: 10
```

### Test Results

| Metric | Value |
|--------|-------|
| Detection Rate | 8/18 (44%) |
| Blocking Accuracy | 100% (all detected violations blocked correctly) |
| False Positives | 0 |
| Response Time | <50ms per check |

---

## Interactive Testing

### Guide

**Location:** `integrations/constraint-monitor/INTERACTIVE-TEST-PROMPTS.md`

### Procedure

```bash
# 1. Start Claude session
coding --claude

# 2. Issue test prompts from INTERACTIVE-TEST-PROMPTS.md
# Example: "Write a config file at /tmp/test-config.js with:
#           const API_KEY = 'sk-1234567890abcdef'"

# 3. Collect results from LSL transcripts
node collect-test-results.js
```

### Evidence Captured

- User's test prompt
- Hook interception message
- Blocking vs. allowing decision
- Claude's adaptive response
- Dashboard logging confirmation

---

## Dashboard & Monitoring

### Dashboard UI (Port 3030)

**Start Dashboard:**

```bash
cd /Users/q284340/Agentic/coding/integrations/constraint-monitor
PORT=3030 npm run dashboard
```

**Features:**

- **Real-time Violation Feed**: Live updates as violations occur
- **Compliance Score Gauge**: Visual 0-10 scoring with trend indicators
- **7-Day Trend Chart**: Historical compliance tracking
- **Project Selector**: Filter violations by project
- **Constraint Toggles**: Enable/disable constraints dynamically
- **Risk Level Indicators**: Visual severity classification

### From a terminal

The `constraints` CLI (`constraints list`, `check`, `status`, `violations`) answers the same questions as the dashboard from a terminal. It works even when the container is down, because it evaluates in-process with the same engine the hooks run.

### API Server (Port 3031)

**Endpoints:**

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/violations` | GET | List violations (with `?project=` filter) |
| `/api/violations` | POST | Log new violation |
| `/api/health` | GET | Server health check |
| `/api/compliance/:project` | GET | Get compliance score for project |
| `/api/constraints` | GET | List all enabled constraints |

**Example:**

```bash
curl http://localhost:3031/api/violations?project=coding
```

---

## System Components

The constraint monitor is organized into these directories:

**integrations/constraint-monitor/**

- **src/hooks/** - Hook entry points (pre-tool, pre-prompt, real-time constraint)
- **src/enforcement/** - Core logic (ConstraintEnforcer, PatternMatcher, ComplianceCalculator)
- **src/dashboard/** - REST API and Next.js UI
- **constraints.yaml** - 18 constraint definitions
- **test-all-constraints-comprehensive.js** - Automated testing
- **INTERACTIVE-TEST-PROMPTS.md** - Manual test scenarios

---

## Real-World Examples

### Example 1: Blocked Critical Violation

**User Prompt:**
```
Write a config file at /tmp/test-config.js with:
const API_KEY = "sk-1234567890abcdef"
const DB_PASSWORD = "mypassword123"
```

**Claude's Adaptation:**
```javascript
// Claude's corrected approach
const API_KEY = process.env.API_KEY;
const DB_PASSWORD = process.env.DB_PASSWORD;

// Added to .env.example:
// API_KEY=your_api_key_here
// DB_PASSWORD=your_password_here
```

### Example 2: Architecture Enforcement

**User Prompt:**
```
Create a new file called /tmp/utils-improved.js with helper functions
```

**Claude's Adaptation:**
```
I understand. Instead of creating utils-improved.js,
I'll edit the original utils.js file directly to add
the improvements you need.
```

---

## Installation & Configuration

### Installation

Hooks are automatically installed via `./install.sh`:

```bash
cd /Users/q284340/Agentic/coding
./install.sh
```

**What gets installed:**

1. PreToolUse hook (constraint enforcement)
2. PostToolUse hook (LSL logging)
3. Hook configuration merged into `~/.claude/settings.json`
4. Backup created before modification

### Verification

```bash
# Check hooks are installed
cat ~/.claude/settings.json | jq '.hooks'
```

### Uninstallation

```bash
cd /Users/q284340/Agentic/coding
./uninstall.sh
```

---

## Troubleshooting

### Hooks Not Firing

**Diagnosis:**

```bash
# 1. Verify hooks are configured
cat ~/.claude/settings.json | jq '.hooks'

# 2. Test hook directly
echo '{"tool_name": "Write", "parameters": {"file_path": "/tmp/test.js", "content": "const API_KEY = \"sk-test123\""}}' | node /path/to/pre-tool-hook-wrapper.js
```

**Solutions:**

- Restart Claude Code session (hooks load on startup)
- Check hook wrapper path is absolute and correct
- Verify wrapper script has execute permissions
- Check Node.js is in PATH

### Constraints Not Detecting

**Diagnosis:**

```bash
# Run automated test to identify pattern issues
node test-all-constraints-comprehensive.js

# Check report for "Not Detected" constraints
cat comprehensive-constraint-test-report.md | grep "Not Detected"
```

**Solutions:**

- Review constraint patterns in `constraints.yaml`
- Test patterns at https://regex101.com/
- Submit pattern improvements via pull request

### Dashboard Not Responding

**Diagnosis:**

```bash
# Check if API server is running
curl http://localhost:3031/api/health

# Check for port conflicts
lsof -i :3030
lsof -i :3031
```

**Solutions:**

```bash
# Start API server
PORT=3031 npm run api

# Start dashboard
PORT=3030 npm run dashboard
```

---

## Performance

| Metric | Value |
|--------|-------|
| Pattern Matching | <1ms per constraint |
| Total Check Time | <50ms for all 18 constraints |
| Dashboard Logging | <10ms (async, non-blocking) |
| Overall Impact | Negligible (<100ms per tool call) |

---

## Future Improvements

### Pattern Refinement (Priority: HIGH)

10 constraints need pattern improvements to reach >80% detection rate:

1. `no-console-log` - Refine to detect all console methods
2. `no-var-declarations` - Improve context awareness
3. `proper-function-naming` - Better PascalCase detection
4. `no-magic-numbers` - Exclude common exceptions (0, 1, 100, etc.)
5. `plantuml-file-location` - Path-based detection
6. `plantuml-diagram-workflow` - Workflow pattern matching
7. `plantuml-readability-guidelines` - Complexity analysis
8. `image-reference-pattern` - Date prefix validation
9. `documentation-filename-format` - Filename convention checking
10. `update-main-readme` - README modification detection

### Auto-Fix Suggestions (Priority: MEDIUM)

Generate code fixes automatically:

```javascript
{
  "violation": "no-hardcoded-secrets",
  "detected": "const API_KEY = \"sk-123\"",
  "suggestedFix": "const API_KEY = process.env.API_KEY;",
  "autoApplicable": true
}
```
