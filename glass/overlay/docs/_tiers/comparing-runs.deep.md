## Two ways to compare

| | `glass ab` | by hand |
|---|---|---|
| What varies | the model (provider/model) of one agent | anything: agent, model, instruction files, MCP servers |
| Who runs it | glass: interleaved, repeated, each trial in a fresh copy | you, one run after the other |
| Result quality | your `--check` command's exit code | you read the answers |
| Where to read it | `glass ab report`, `glass ui` → **A/B** | `glass ui` → **Sessions** |

## `glass ab`

```sh
glass ab run --agent pi|opencode|claude|copilot \
  --variant <label>=<provider>/<model> --variant <label>=<provider>/<model> [more variants] \
  --prompt "…" | --prompt-file task.md \
  [--repeats N] [--check "<command>"] [--repo <dir>] [--label <name>] \
  [--timeout <s>] [--check-timeout <s>] [--seed N] [--keep] [--agent-arg <arg>]… \
  [--before-trial "<command>"] [--before-trial-timeout <s>]
glass ab list [--json]
glass ab report [<id>|latest] [--json|--csv]
```

### What one trial is

1. **A fresh copy of the repository.** For a git checkout: a clone at your `HEAD` (it
   shares the object store, so it is quick; with `--exclude`, `--leak-term` or
   `--leak-file` it is a new repository with one commit instead — see
   [Keeping the answer out](#keeping-the-answer-out)), with every path that differs from `HEAD`
   laid over it — staged, unstaged, deleted — and every untracked file that is not
   ignored. Ignored files (`node_modules`, `.venv`, build output) are **not** copied: a
   `--check` that needs installed dependencies must find them outside the repository.
   Not a git checkout: a plain copy. The agent starts where `--repo` points inside it.
2. **The `--before-trial` hook**, when given: run in the copy through the system shell
   (as the check is), its output in `before.log`, with these set:

    | Variable | Value |
    |---|---|
    | `GLASS_AB_EXPERIMENT` | the experiment id |
    | `GLASS_AB_VARIANT` | the variant's label |
    | `GLASS_AB_TRIAL` | the trial number (1, 2, …, in the order trials run) |
    | `GLASS_AB_MODEL` | the variant's `provider/model` (claude, copilot: the model) |

    A non-zero exit, or running longer than `--before-trial-timeout` (default 60 s),
    fails the trial: it is recorded with the reason (`before-trial failed (exit 3)`,
    `before-trial timed out after 60 s`), counted among the variant's agent failures,
    and neither the agent nor the check runs. The experiment goes on with the next
    trial. The hook runs before the trial's session opens, so a failed one has no
    session.
3. **A glass session of its own**, tagged with the experiment id, the variant and the
   trial number (the tag is on the session record in `data/measurements/`). Every call
   of the trial is a row under the session's task id; the experiment file records which
   task id each trial had. That is the join.
   [Offload](offload.md) does not apply to it: a trial's calls go to the model its variant
   names, and the Routing tab shows them as **A/B test**. The trial's result stands once, on a
   line above its calls: it is the verdict on the trial, not on a single call.
4. **The agent, non-interactively**, with stdout and stderr kept in the trial's
   `agent.log`. Each agent gets the flag it needs to act without asking, because a
   question nobody can answer would hang the run:

    | Agent | Command line |
    |---|---|
    | pi | `pi -p --no-session --approve --provider <p> --model <m> <prompt>` |
    | opencode | `opencode run -m <p>/<m> --dangerously-skip-permissions <prompt>` |
    | claude | `claude -p <prompt> --model <m> --permission-mode acceptEdits` |
    | copilot | `copilot -p <prompt> --model <m> --allow-all-tools --no-ask-user` |

    `PWD` is set to the copy and `GIT_CEILING_DIRECTORIES` to the trial's directory, so
    an agent that reads `PWD` or runs git finds the copy, not the directory `glass ab`
    was started in. The copy is a scratch directory, but the agent's tools still run on
    your machine with your rights unless `--confine` is given. `--agent-arg` adds arguments (repeatable). The prompt is passed
    exactly as given: single-turn modes (`opencode run`, `copilot -p`) may stop after a
    plan without editing anything — ask for the change explicitly in the prompt.
5. **The check**, in the same copy, through the system shell: exit code 0 = pass. Its
   output is in `check.log`. It runs even when the agent failed (an agent can exit
   non-zero after doing the work).
6. The copy is removed (`--keep` keeps it, under the trial's directory).

A trial whose agent exits non-zero, times out (`--timeout`, default 1800 s) or cannot
start is an **agent failure**: recorded on the trial, counted per variant, never left
out. A trial with no measured call is counted as **unmeasured** — usually a provider
that did not go through glass (an HTTPS host glass does not intercept).

### Keeping the answer out

An agent with tools reaches whatever it can read. If the answer to the task exists
anywhere it can get to — an answer key in the repository, a questions file with golden
answers in `~/Downloads`, the training data a fine-tune was made from, a session log
from the day the questions were written — some trials will find it. A leaked answer is
a correct answer, so the pass rate goes up and looks exactly like a model that knows.
Three options keep it out, and the scan tells you when they did not.

**`--exclude <glob>`** (repeatable) removes paths from every trial's copy. `**` spans
directories; a pattern without `/` matches a name at any depth, as in `.gitignore`.

**`--leak-term <text>`** and **`--leak-file <file>`** (both repeatable) name what must
not reach the model: a term is matched as a sequence of words (case and punctuation
ignored), a file by its 6-word passages. Passages the prompt contains are dropped — a
questions file holds the question, and the agent is meant to see that — and a term
that is in the prompt is refused. With either option:

- **The copy has no history.** It is a new repository with one commit of its files:
  nothing to `git show` an excluded file from, no objects shared with your
  repository, no remote pointing back at it.
- **Containment is verified before the first trial.** A copy is made the way trials get
  it and scanned; if a file in it still contains a leak term or 3 or more passages of a
  leak file, `glass ab run` names the files and does not start.
- **Every model call is scanned.** The daemon reads each request of the trial's session
  before forwarding it — on every route: claude's base URL, the HTTPS interception,
  the relays — and splits it into what the model **received** (system prompt, user
  turns, tool results) and what it **produced** (its own turns and tool calls). A leak
  term, or 3 or more passages of a leak file, in received text that the model had not
  written itself makes the trial **contaminated**. A model that knows the answer,
  writes it to a file and reads the file back is not contaminated. Fewer passages are
  recorded as *weak* and do not count.
- **A contaminated trial stays out of the pass rate.** Its check result is kept; the
  report counts it per variant (*contaminated trials*), marks it `void (leak)` in the
  trial table and names what reached the model.

The spec the daemon scans with holds hashes only (`data/ab/<id>/leak.json`): the terms
and passages themselves are not written anywhere the agent could read them, and the
experiment file records how many terms and which files, not their content.

The scan is the guarantee, and it holds for every agent on every platform: whatever an
agent reads, the model only knows it once it has been sent, and everything sent passes
through glass. **`--confine`** adds prevention on top — the agent cannot read the
answer in the first place, so a trial is not spent on a run that will be void. It runs
the agent in the platform's file-system sandbox. The agent sees:

| | |
|---|---|
| read | the system's directories (`/usr`, `/bin`, `/etc`, `/opt`, `/System`, `/Library`, …) and the agent's installation (with node, for an agent that is a node script) |
| read and write | the trial's copy, a temp directory of its own (`TMPDIR`), and the agent's own state — login, settings — with its session history hidden |
| nothing | the home directory, `/tmp`, mounted volumes and every other top-level directory (`/workspace`, `/app`, `/mnt`, …) |

| Platform | Sandbox | Session history hidden |
|---|---|---|
| macOS | `sandbox-exec` with a generated profile | pi `sessions`; claude `projects`, `sessions`, `todos`, `shell-snapshots`, `file-history` and the like; copilot `history-session-state`, `logs`; opencode `storage`, `snapshot`, `log`. copilot's `session-state` stays readable: copilot reads its new session back from there |
| Linux | bubblewrap (`bwrap`): an empty tmpfs over what is hidden | as on macOS, and copilot's `session-state` too |
| Windows | none: the agent runs unconfined (`--box` runs there) | — |

bubblewrap needs user namespaces. Many containers (a default Docker container among
them) do not allow them. Where no sandbox can run, `glass ab run` says so, runs the
agent unconfined and records why (the report's *kept out* line: `not confined (…)`);
with `--leak-term`/`--leak-file` every model call is still scanned. The network is not
confined: the agent must reach glass and its model. What the sandbox cannot see — a
hook that adds to the prompt, a page a tool fetches — the scan still does.

![Each trial's agent runs in a box holding its copy and its login; your machine stays outside; the only way out is a gate to glass, which scans every model call.](images/glass-ab-isolation.png)

**`--box`** runs each trial's agent in a container instead: coding's agent box
(`coding box build`), an image with claude, copilot, opencode and pi in it. Inside it
is always Linux, so it is the same on macOS, Windows (Docker Desktop) and Linux. The
agent gets:

| | |
|---|---|
| its trial copy | read-write, at the same path (on Windows `C:\x` is `/c/x`); a copy that shares git objects with your repository gets its own first |
| a home of its own | an empty tmpfs, holding the agent's **login** and nothing else: claude's credentials and account (copied from the box home volume, `--box-home`, default `coding-box-home`; its project state left out), opencode's and pi's from the host. Never a session store, a prompt history or a file history — they hold earlier trials' answers. The volume itself never enters the box: a helper container without a network copies out this agent's files, and writes a login token it refreshed back |
| the host's provider config | pi's agent dir without its sessions, opencode's config — copies in the trial directory |
| the network | an `--internal` network whose only other member is the box's gate. The gate leads to a door that `glass ab` opens in front of the glass daemon, and for claude to its login hosts. The door passes only this trial's session: its model calls, so each one passes glass and its scan, and for the other agents connections to the model hosts glass decrypts, their login hosts, the HTTPS providers in their config and what you add with `--box-allow <host>`. glass's settings and records, other hosts and this machine's own services are refused, and each trial's output lists what was |
| the environment | what the session sets (glass routing, loopback URLs pointed at the gate) and a login given by env; not the host's own |

**The `--check` runs in a box too**, one of its own on the trial copy: the agent may have
changed the very test script the check starts, and on your machine that would run with
your rights. This box has the same limits, no network, no login and nothing of your
environment. Inside it the check is a `sh` command line, on Windows too, with what the
image has: Node, npm, git, make and Python 3, but not your project's packages or pytest.
A check that calls a judge model needs `--check-on-host`. A check that needs more tools: build an image on top of `coding-agent-box` and name it with
`--box-image`, or give `--check-on-host`, which runs the check on your machine on files the
agent changed. The run's header says which. `--before-trial` always runs on your machine: it
runs before the agent has touched the copy.

The agent is the image's build of it, so both variants run the same one, and claude
runs under the box's built-in guard. Its version is the image's, not the host's, and
so is its model catalog: a model id the host's opencode knows may be missing in the
box's, or reached by another API. `docker run --rm --entrypoint <agent> coding-agent-box
--version` says which. A path in `--agent-arg` is passed as it is but not mounted: the
box sees its copy and nothing else. Where the box cannot start — no Docker, no image —
`glass ab run --box` says what to do and does not start: unlike `--confine`, it names a
setup you can make, not a platform's limit. Logins:

- **claude** — a login made inside the box once (`coding --claude --box`), or
  `ANTHROPIC_API_KEY` / `CLAUDE_CODE_OAUTH_TOKEN`.
- **copilot** — its login lives in the OS keychain, which no container can read: export
  `COPILOT_GITHUB_TOKEN` (`GH_HOST` too for a GitHub Enterprise host). glass passes it in
  by name; it never appears on a command line.
- **opencode**, **pi** — their own login files, from the host.

What differs between platforms is only how the gate reaches glass's daemon on
127.0.0.1, and glass picks it from the Docker engine, not the OS: a desktop engine
(Docker Desktop on macOS, Windows or Linux, and in WSL through its integration;
Rancher Desktop, OrbStack) reaches the host's loopback itself; a native engine (Linux,
or dockerd inside WSL) does not, so for the run glass forwards the Docker bridge's
address to the daemon. The agent in the box sees the same either way. `--box` and `--confine` are two
ways to confine the agent; give one.

### One server, two weights

Two variants may name the same `provider/model`; only their labels must differ. That is
how a base model and its LoRA fine-tune are compared on **one** llama-server: start it
with the adapter loaded but switched off, and let `--before-trial` switch it per trial.

```sh
llama-server -m base.gguf --lora tuned.gguf --lora-init-without-apply \
  --slot-save-path ./slots --cache-ram 0 --port 8080
```

- `--lora-init-without-apply` loads the adapter at scale 0: the server starts as the
  base model.
- `--slot-save-path` is required for any `POST /slots/<id>?action=…`, erase included
  (without it llama-server answers that it does not support slot actions).
- `--cache-ram 0` switches off the host-memory prompt cache. It keeps prompts of idle
  slots and loads the best-matching one back into a slot by tokens alone, whatever
  adapter scale they were computed under, and erasing a slot does not clear it.

`lora-scale.mjs`, the hook (Node, so it runs the same on Windows):

```js
// Put llama-server on this trial's weights, then start every slot cold.
const server = process.env.LLAMA_URL || 'http://127.0.0.1:8080';
const scale = process.env.GLASS_AB_VARIANT === 'tuned' ? 1 : 0;
const call = async (method, route, body) => {
  const r = await fetch(server + route, {
    method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`${method} ${route}: HTTP ${r.status} ${await r.text()}`);
  return r.json();
};
await call('POST', '/lora-adapters', [{ id: 0, scale }]);
for (const slot of await call('GET', '/slots')) await call('POST', `/slots/${slot.id}?action=erase`);
console.log(`${process.env.GLASS_AB_TRIAL} ${process.env.GLASS_AB_VARIANT}: lora scale ${scale}, slots erased`);
```

```sh
glass ab run --agent pi \
  --variant base=local-llama/qwen --variant tuned=local-llama/qwen \
  --before-trial "node lora-scale.mjs" --prompt-file task.md --check "python -m pytest -q" --repeats 5
```

Put the script where the trial's copy finds it — in the repository (it is copied with
your uncommitted files) or by an absolute path. A failed call throws, the hook exits
non-zero, and the trial is recorded as failed instead of running on the wrong weights.

**Why the erase matters.** `POST /lora-adapters` only sets the server's global scale. A
request that carries no `lora` field of its own — the agents' requests do not — runs on
that global scale, but llama.cpp clears a slot's prompt cache only when a request's own
`lora` field differs from the slot's. So after a switch the slot would reuse the
key-value cache of the previous trial's prompt — the system prompt and tool definitions
every trial shares — computed under the other weights: the tuned trial would partly run
on the base model's activations, and the cache hit would also make it look faster. The
erase makes every trial start cold on its own weights. "answered by" in the report does
not catch this: both variants name the same model.

### Order

Each round runs every variant once, in an order shuffled for that round from a seeded
random generator (`--seed`, recorded either way). Interleaving puts whatever drifts
during the experiment — a warming prompt cache, a busy model server, the network — on
every variant alike, rather than on the one that happened to run last. Trials run one
after the other, never in parallel.

### What the report measures

Per variant:

| Row | Meaning |
|---|---|
| answered by | the model the calls' rows name — check that each variant really ran where you pointed it |
| trials, agent failures, unmeasured | as above |
| contaminated trials | with `--leak-term` or `--leak-file`: trials whose model was sent what they name. Not in the pass rate |
| pass rate | trials whose `--check` passed ÷ trials checked, contaminated trials left out. Without `--check`: none |
| wall time mean ± sd | the agent run of each trial, start to exit (sample standard deviation) |
| call latency p50 / p95 | request to the last byte of the response, over all calls of the variant |
| TTFT p50 | time to first token: request to the first generated token — content, reasoning or a tool call — of a **streamed** response, over the streamed calls (their number in brackets). A buffered response has none |
| tokens in / trial | fresh input, cache reads apart (as everywhere in glass) |
| tokens out / trial | output tokens, reasoning included |
| of which reasoning | reasoning tokens as the server reports them (`completion_tokens_details` / `output_tokens_details`). llama.cpp's server reports none, so its rows say 0 — its reasoning text is in the output count |
| calls, tool calls, turns / trial | LLM calls; tool calls the model emitted; turns = calls of the agent's own loop (those that carried tool definitions — titles and summaries are not turns) |

Means are per trial, latencies over calls. `--json` has the same per variant plus totals
and every trial; `--csv` is one row per trial.

!!! warning "What the numbers do not say"
    - **Quality is your check, nothing else.** glass does not read the answers. The
      check can be a test, or a script that has a model grade the answer against a
      reference (run it outside glass, or the reference passes through the daemon). A
      check that passes too easily makes every variant look good.
    - **Few trials are noisy.** With three rounds, a difference smaller than the ± spread
      is not a difference. Repeat more before concluding.
    - **Latency is measured at glass**, between the agent and the model server: the
      network to a remote server is in it, the agent's own work between calls is not
      (that is in wall time).
    - TTFT, tool calls and reasoning tokens are recorded from the release that brought
      `glass ab` on; calls recorded before it read as not measured (—), never as 0.

### While it runs

`glass ui` → **A/B** polls the experiment every few seconds:

- **Progress** — trials done of planned, the mean trial's length, and the time left at
  that pace.
- **The running trial** — its step (copy → switch model, with `--before-trial` → agent →
  check) and how long it has been in it; during the agent run, its model calls so far,
  output tokens, tokens per second, when the last call finished, and its session.
- **A bar per trial**, to one scale: the model switch in grey, the agent run in the
  variant's colour, the check lighter, with each trial's outcome. The running trial
  grows as it runs; the trials still to come are outlined at the mean trial's length.
- **Where the time goes** — hints that appear only when the measurements show the cause:
  slow generation (output tokens per second of call time, below 25, with what shortens
  it: a quantised GGUF on a local llama.cpp server, a faster endpoint), trials that ran
  until `--timeout` and the share of the time they took, with a bound from the other
  runs' median, a `--before-trial` hook or a check taking 15 % or more of the time, and
  trials whose agent made three times the median number of calls.

`glass ab run` prints the same hints under *where the time goes* at the end, and
`--json` carries them as `advice`, the running trial as `current` and the pace as
`progress`.

### Where it lives

`~/.glass/data/ab/<id>/experiment.json` — the experiment, rewritten after every trial —
and `trials/<n>-<variant>/agent.log`, `check.log` (and `before.log` with `--before-trial`),
`leak.json` with `--leak-term`/`--leak-file`. The UI reads it through the daemon
(`/api/ab`, `/api/ab/<id>`), so **A/B** updates while `glass ab run` is still going.
Ctrl-C stops the running agent and ends the experiment as `aborted`; its trials so far
stay in the report. An experiment whose `glass ab run` died shows as `interrupted`.

## By hand

Anything you can vary between two `glass <agent>` runs:

| Variant A | Variant B |
|---|---|
| `glass claude` | `glass opencode` — different agents, same task |
| `--model …-haiku…` | `--model …-sonnet…` — different models |
| a project with a long `CLAUDE.md` | the same project without it — instruction-file cost |
| many MCP servers enabled | few — tool-definition cost |

1. **Fix the task.** Use the same prompt, the same repository state and non-interactive
   mode (`-p`, `run`) so both runs do the same work.
2. **Run each variant** through glass, one after the other.
3. **Compare in Sessions** — one row per run:

    ![Sessions, four agents on one task](images/ui-sessions-one-task.png)

    Above, four rows ran the same task: Claude Code (10:02) used 2 calls and 116K tokens,
    OpenCode (10:03) 4 calls and 88K, pi (10:03) 2 calls and 6.8K, copilot (19:09) 2
    calls and 58K — mostly a difference in how much context (system prompt, tool
    definitions) each agent sends. The 10:09 and 10:11 rows are interactive Claude Code
    sessions with other prompts.

4. **Compare the windows** — **Context** on each row:

    | | OpenCode | Claude Code |
    |---|---|---|
    | Explainer | ![opencode](images/ui-context-explainer.png) | ![claude](images/ui-context-explainer-claude.png) |

5. **Repeat** each variant a few times. A single run is an anecdote: agents are
   non-deterministic, and the first run of a session writes the cache that later runs
   read.

## Reading the result

- **Tokens per run** — the total cost of doing the task.
- **Cache share** — a variant that keeps its prefix stable re-uses the cache; one that
  changes the prompt early in the window pays full price every turn.
- **Window anatomy** — where the bytes go. Tool descriptions and instruction files are
  the usual levers.
- **Context** on a trial's session (A/B → Session) works for `glass ab` trials too.

## Not included

No built-in judge (a `--check` can call one), no significance test, no parallel trials, and no comparison of different
agents within one `glass ab` experiment (variants differ in the model only).
