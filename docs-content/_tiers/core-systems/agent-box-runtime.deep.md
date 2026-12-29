## Docker or Podman, and the box's limits

The box runs on Docker or Podman. `CODING_CONTAINER_ENGINE=docker|podman`
picks one. By default it is Docker if it answers, else Podman. A `docker` that
is really Podman (the `podman-docker` shim) is treated as Podman. On macOS and
Windows both engines run in a VM, so the choice changes nothing about the
boundary. On native Linux, **rootless Podman** is the stronger one: the Docker
daemon runs as root, and so does anyone in the `docker` group. Under rootless
Podman, root in the container is not root on the host. The box keeps your uid
there (`--userns=keep-id`), so files written to the workspace stay yours.

Every box, interactive or sealed, runs with:

| Flag | Why |
|---|---|
| `--cap-drop ALL`, then `CHOWN`, `SETUID`, `SETGID`, `DAC_READ_SEARCH` back | What the entrypoint needs as root to give the home to your user and switch to it. The agent itself ends up with none. |
| `--security-opt no-new-privileges` | No setuid binary or file capability can raise the agent's privileges. |
| `--pids-limit 4096` | A runaway or fork-bombing agent stops at a ceiling. |
| `--memory`, `--cpus` | See below. |

The gate is stricter still: it runs as nobody, read-only, with no
capabilities and at most 256 processes.

The limits depend on what the box is for:

| | CPUs | Memory | Processes |
|---|---|---|---|
| Interactive (`coding --<agent> --box`) | not limited | 75% of the engine's memory | 4096 |
| Sealed (`kgbench`, `experiment-run`, `glass ab` with `--box`) | 2 | 4g | 4096 |

The interactive memory ceiling protects the services that share the engine
(`coding-services` runs in the same VM). The sealed CPU and memory share is the
same for every cell, so timings compare across cells and one cell cannot
starve the rest. `CODING_BOX_CPUS`, `CODING_BOX_MEMORY` (a size such as `6g`,
or a fraction of the engine's memory such as `0.5`) and `CODING_BOX_PIDS`
override a limit, and `off` lifts it. Asking for more CPUs than the engine has
is clamped to what it has.

A sealed run records its engine and the limits it actually applied (`run.json`
`box.runtime`, and the experiment record for `glass ab`). Compare runs only
with runs made under the same engine and limits.

Podman specifics, all handled by the box:

- Rootless Podman can apply a limit only when systemd delegates the cgroup
  controller (the usual case on a systemd host). Without delegation (cgroupfs
  manager), the box runs without that limit and says so, and a sealed run
  records that in `limit_notes`.
- The gate writes its "ready" line to a file log (`--log-driver k8s-file`).
  With Podman's default journald driver, `podman logs` returns nothing to a
  user without journal access.
- On rootless Podman the gate reaches the host through pasta's
  `host.containers.internal`, which lands on the host's primary address, not
  its loopback. A sealed run's forwarders listen there and drop every
  connection that does not come from this machine.

## Session logs from the box

Session logging, token capture and the status-line context gauge run on the
host and read each agent's own session store. All four agents behave the same
in the box and on the host: every session is logged. They differ only in how
the store reaches the host.

| Agent | Session store on the host | How a boxed session gets there | How an observation is marked box or host |
|-------|---------------------------|--------------------------------|------------------------------------------|
| Claude Code | `~/.claude/projects/<dir>/<session>.jsonl` | this project's folder is mounted into the box; the boxed Claude writes the same files. A session in a git worktree elsewhere is not logged | by session id: the launcher pins it (`--session-id`) and records it — exact |
| Copilot CLI | `~/.copilot/session-state/<id>/events.jsonl` | the folder is mounted into the box | by time: a box run of Copilot in that project was live then |
| OpenCode | `~/.local/share/opencode/opencode.db` (one SQLite database, WAL) | **not** shared: the box keeps its own database and exports a single-file copy to `~/.coding/box/opencode/<home volume>/opencode.db` (below) | by store: read from the box copy or the host database — exact |
| Pi | `<project>/.observations/pi-sessions/` | already in the project, which the box mounts | by time, as for Copilot |

**Why OpenCode is different.** OpenCode keeps all its sessions in one SQLite
database in WAL mode, and forces that mode. WAL needs a shared-memory index
(the `-shm` file, mapped into memory) and file locks, and neither works across
the VM boundary between the Linux box and the macOS host. Two sides opening
the same live database could corrupt it. So the box gives OpenCode its own
database on the box's home volume (`OPENCODE_DB`), where only the boxed
OpenCode writes, and runs it under `scripts/box-opencode-sync.mjs`. That
wrapper copies the database with SQLite's backup API every few seconds (when
it changed) and once more when OpenCode exits, switches the copy to a plain
single-file journal and renames it into place. The host only ever reads that
finished copy, next to its own database (`lib/lsl/opencode-dbs.cjs`), so a
boxed session reaches the logs a few seconds late. Problems with the copy go to
`sync.log` next to it, never to the terminal.

**Box or host on each observation.** The launcher on the host appends one line
when a box starts and one when it ends to `~/.coding/box/sessions.jsonl`
(agent, project, protection level, Claude's session id). The file is outside
every box mount, so an agent can neither forge nor erase it. Session logging
looks each observation up there (`lib/agents/box-sessions.cjs`) and stores
`box`, `strict` or `host`; the dashboard's Observations tab shows it next to
the agent:

- a solid **▣ box** or **▣ strict** badge — the agent ran in the agent box;
- a dashed **host** badge — it ran on the host (`--no-box`, or a tier
  without the box);
- no badge — the session was launched before box runs were recorded (the
  registry's first line), so it cannot be told. This goes by when the
  *session* started, not the observation: a session launched earlier stays
  unmarked for as long as it runs.

Matching by time (Copilot, Pi, and a Claude resumed with `--continue`) cannot
tell two sessions of the same agent apart when one runs boxed and one on the
host in the same project at the same time. A box run whose launcher was killed
without writing its end line is closed when its process is gone, so it never
marks later host sessions as boxed. A session that was already running when
this was installed is marked from its next launch.

## Measured runs in the box

`glass ab run --box` runs each trial of an A/B experiment in this image, so a
measured agent is contained the same way on macOS, Windows, WSL and Linux. A
trial box differs from a session box in what it leaves out:

![Each trial's agent runs in a box holding its copy and its login; your machine — the answer key, your home, other repositories, session history — stays outside; the only way out is a gate to glass, which scans every model call.](../images/glass-ab-isolation.png)

| | session box (`coding --<agent> --box`) | trial box (`glass ab run --box`) |
|---|---|---|
| project | your workspace, read-write | the trial's copy, read-write; nothing else |
| home | the project's home volume | an empty tmpfs with the agent's login only, copied from the `coding-box-home` volume (claude) or the host (opencode, pi); copilot logs in with `COPILOT_GITHUB_TOKEN`. The volume itself is never mounted where an agent runs |
| transcripts | mounted from the host, for session logging | none: earlier sessions hold earlier trials' answers |
| network | the gate: LLM proxy, guard, view-only UIs, the agent's login | the gate, to a door in front of the glass daemon that passes only this trial's model calls, its model and login hosts, and `--box-allow` hosts; every model call passes glass and its leak scan |
| what the agent leaves behind | in your project; read the exit report | in the copy, which is deleted. The `--check` that runs on it gets a box of its own, unless you give `--check-on-host` |

The image's guard still applies to claude. What glass checks on top, and how a
trial whose model was sent the answer is kept out of the pass rate, is in glass's
*Comparing Runs* page.
