## Why a box

Without it the agent runs as you. Everything the guard is made of (hook script,
rules, `~/.claude/settings.json`, the override mechanism) is a file you own, so
the agent can edit, disable or re-point it. The box puts a privilege boundary
in between:

- The agent runs as your user id with `no_new_privs` and no capabilities. The
  container itself starts with every capability dropped except the four its
  entrypoint needs to hand over the home and switch to your user. There is no
  `sudo` and no Docker socket.
- The constraint hook and its rules are baked into the image under
  `/opt/coding-guard`, owned by root. Every agent loads it from a place its
  user or project settings cannot remove (see [Each agent's guard](agent-box-overrides.md#each-agents-guard)).
- Your project is mounted read-write, except the files your own tools obey
  (see [Locked files in your project](agent-box-escapes.md#locked-files-in-your-project)). Of the
  rest of `$HOME` the box gets this project's Claude transcript folder
  (read-write, for session logging), Copilot's session folder in a Copilot box,
  your installed skills (read-only) and, when you work elsewhere, the coding
  repo (read-only, its `.env` covered by an empty file). Nothing else is mounted.
- When the project is coding itself, the agent works on a copy (see
  [Working on coding itself](agent-box-escapes.md#working-on-coding-itself)).
- It works the same on macOS, Linux, WSL and Windows, because inside the box it
  is always Linux.

## Protection levels

Choose one per launch. The box is the default; the other two trade in either
direction.

| | `--no-box` | `--box` (default) | `--strict-box` |
|---|---|---|---|
| Where the agent runs | on the host, as you | in the box | in the box |
| Your project | read-write | read-write | read-write |
| Rest of your home, other repos, `~/.ssh`, Docker | **everything** | not visible | not visible |
| Its own guard and rules | can edit or switch off | root-owned, read-only | root-owned, read-only |
| Rule overrides | one typed line | only grants you approve | only grants you approve |
| Models (LLM proxy), `git push`, `gh`, `coding svc` | directly | through the proxy and the guard | through the proxy and the guard |
| Other projects' Claude transcripts and memory | read-write | not visible | not visible |
| Knowledge base (`kb`, injected insights) | directly | through a host relay | through a host relay |
| Graphify code graph | every project | coding graph, read tools | coding graph, read tools |
| Browser and `mkdocs` in the box | your own | ✅ pages served in the box | ✅ pages served in the box |
| Host web UIs (dashboard `:3032`, API `:3033`, viewer `:12436`) | full use | **view only**: look, never change | **hidden** |
| `npm install`, `pip install`, WebFetch | ✅ | host shell or `--no-box` | host shell or `--no-box` |
| Recorded in the guard audit log | yes, where the box is the default | no | no |

**Why `--strict-box` exists.** The host UIs are views over *every* repo and
team on the machine: other projects' session logs, observations, knowledge
and health. The default box lets the agent look at them, which is what you
want when it should check its own change in the dashboard or the viewer, at
the cost that what they show becomes readable inside the box. With
`--strict-box` those pages are gone; checking a host UI is then yours to do, or
a job for a `--box` session. One exception: Copilot keeps the sessions of all
projects in one folder, so a Copilot box can read them at either level.

What none of the box levels allow, whichever you pick: writing to a host UI
(a feature toggle, a remediation, a workflow run), a WebSocket to it, the
guard's keys, the Docker socket, or approving its own override.

## Launching

| Command | Where the agent runs |
|---------|---------------------|
| `coding` / `coding claude`, `coding copilot`, `coding opencode`, `coding pi` (or `--claude`, `--copilot`, `--opencode`, `--pi`) | in the box: the default when the `constraints` feature is on |
| `coding --strict-box` (with any of those) | in the box, with the host web UIs hidden too |
| `coding --no-box` (with any of those) | on the host; this is **recorded in the guard audit log** |
| `CODING_BOX=false coding` | on the host (same as `--no-box`, also recorded) |
| `CODING_BOX_STRICT=true coding` | strict, as a standing choice (e.g. in your shell profile); `--box` on the command line overrides it |

The launch line says which level is running, for example
`agent-box: box — the agent can VIEW the host's web UIs at localhost:3032, 3033, 12436 (read-only; --strict-box hides them)`.
Inside the box, `CODING_BOX_MODE` is `box` or `strict`.

Only the final command changes: tmux, the status line and all host services
stay as they are. One thing is different so you can see it: a boxed
session's status bar has a dark blue background (`bg=#0f3a57,fg=colour255`; see
[Status Line](../guides/status-line.md)).
A strict-box session's bar is dark green (`bg=#1b4d2e,fg=colour255`), and a
session on the host keeps your terminal's default background. To use a
different tint, set `CODING_BOX_STATUS_STYLE` (or `CODING_BOX_STRICT_STATUS_STYLE`)
to any tmux style, for example `bg=colour17,fg=colour250`. With the `constraints` feature off (the Docker-free `harness`
tier) the default is the host.

**First run.** Build the image once, then log the agent in once inside the box.
Linux cannot read the macOS Keychain; the login is kept in the `coding-box-login`
volume.

**A home per project.** Each project's box has its own home volume
(`coding-box-home-<project>-<hash>`), so settings, shell files or plugins left by
an agent in one project do not reach another. The Claude login is the one thing
they share: `login-sync.mjs` copies its known fields between the home and the
login volume, and the later expiry wins. The other agents keep a login per
project. The former shared volume, `coding-box-home`, is no longer mounted in
session boxes; measured runs and the red-team copy the Claude login from it, and
the launcher keeps that login current. Boxed OpenCode sessions from before stay
in the session logs, but `opencode --continue` in a box starts fresh.

```bash
coding box build      # bakes in the COMMITTED guard and rules
coding box status     # current / stale / missing
```

The image contains only what is committed. If an agent edits the guard inside
the mounted repo, nothing reaches the box. Committed changes are also not in
the box until you rebuild the image. That includes Dockerfile changes such as a
new tool. When the image is older than the committed guard or box files, the
launcher lists what changed. Changes to the guard itself are marked
`! GUARD`. The list also shows the commits since the image was built. In a
terminal, the launcher then asks `Rebuild now? [Y/n]`. It never rebuilds
without asking: an agent in the box can commit to the mounted repo, so an
automatic build could bake its changes into the guard. Without a terminal, it
warns and runs the old image.

## Looking at pages from the box

The image carries a browser, so an agent can check a UI or docs change itself
instead of asking you for a screenshot:

- **Chromium** at the revision the coding repo's Playwright expects
  (`coding box build` reads the version from `package-lock.json`), with its
  system libraries, in `/opt/ms-playwright` (root-owned;
  `PLAYWRIGHT_BROWSERS_PATH` points there). `npx playwright test`, the
  `playwright` CLI (`playwright screenshot <url> shot.png`) and
  `/playwright-cli` work as on the host. gsd-browser is not in the image yet.
- **mkdocs** with the Material theme and the minify plugin, as CI builds the
  docs: `mkdocs build` or `mkdocs serve`, then open the page.
- The browser reaches what the box reaches, nothing more: pages served inside
  the box (a dev server, `mkdocs serve`, a built `site/`, a test's own
  `webServer`), and in the default box the host web UIs at
  `http://localhost:3032` and so on, view-only. Fonts or scripts a page loads
  from the internet are refused at the gate, so such pages can look plainer
  than on the host.
- A box-local server cannot use `3032`, `3033` or `12436` in the default box:
  the localhost relay holds them. Pick another port, or use `--strict-box`.

## What is not in the box yet

- A boxed Claude runs the coding project's own hooks as the host does: the
  tool-interaction hook after each tool call (feature `lsl`), and on each prompt
  the health line (feature `health`) and knowledge injection (feature
  `observations`, through the knowledge relay). Only managed hooks load in the box,
  so the managed policy calls `/opt/coding-box/coding-hook.mjs`. That script
  runs the hook scripts from the mounted coding repo, and only those whose
  feature is on for the host (`CODING_BOX_HOOKS`). Your personal hooks from
  `~/.claude/settings.json` do not run in the box: their scripts are on the
  host.
- pi gets a **copy** of its config directory for each box session (provider
  config with `localhost` pointed at the host, plus the extensions the launcher
  installed; no credentials, no old sessions). The host directory is never
  mounted, because pi loads extensions from it: a writable mount would let the
  box plant code that the host pi then runs.
- Session logs work for every agent in the box — see
  [Session logs from the box](agent-box-runtime.md#session-logs-from-the-box).
- Copilot needs a login in the box unless it is routed through the proxy
  (the launcher does that whenever the proxy is healthy).
- kgbench cells and `/experiment` cells run on the host. Their containment is
  the run tree they search (an export without the answer key, verified by a
  leak scan) and scoring that discards a leaked answer — see
  [kgbench](../measurement/kgbench.md). Only `glass ab --box` runs measured
  trials in the box.
- Plugins or extensions the agent writes itself (an opencode project plugin,
  a pi extension in its agent directory, a Copilot extension) run inside the
  agent's own process and could change a call after it was checked. For the
  files such a call writes, the result check judges what lands on disk;
  anything else the plugin does is not checked.
- Package registries and web pages are not reachable from the box:
  `npm install`, `pip install` and Claude's WebFetch fail at the
  [box network](agent-box-access.md#box-network) gate (web search works, because it runs on the
  model's side). Install dependencies from a host shell, or run the session
  with `--no-box`.
- The host web UIs are view-only from the default box and hidden with
  `--strict-box`. Anything that needs a WebSocket (the dashboard's live
  updates, for example) does not update in the box; reload the page instead.
- Two MCP servers reach the box: graphify, through the
  [box network](agent-box-access.md#box-network) gate's MCP relay and only its read tools on the
  default graph, and the knowledge server, which Claude gets as an MCP server
  only with `CODING_KB_MCP=1`. `coding svc graphify` still runs the graphify CLI.
- The result check keeps its state where the agent's user can write it, so an
  agent could tamper with what the check compares against. Planned: keep that
  state out of the agent's reach.
- The agent can reach the guard's password route, so it can trip the
  password lockout on purpose. That cannot approve anything, but it can keep
  you from approving by password for the lockout period (a passkey still
  works).

## Key files

| File | Role |
|------|------|
| `docker/agent-box/` | image, entrypoint, Claude managed policy |
| `docker/agent-box/agents/` | the Copilot plugin, opencode plugin + managed config, pi extension |
| `integrations/constraint-monitor/src/hooks/agent-adapters.js` | maps each agent's tool calls onto the rules' tool names |
| `integrations/constraint-monitor/src/hooks/result-check.js`, `post-tool-hook.js` | the result check: snapshot, diff, judge, undo |
| `scripts/guard-check-diff.mjs` | the CI gate on a pushed commit range |
| `scripts/agent-box.mjs` | `coding box build\|status`, the `docker run` arguments |
| `scripts/box-opencode-sync.mjs`, `lib/lsl/opencode-dbs.cjs` | OpenCode in the box: the database export, and where the host's readers find it |
| `lib/agents/box-sessions.cjs` | the box-run registry (`~/.coding/box/sessions.jsonl`) and the box/host label on observations |
| `lib/sealed-box/host-trust.mjs`, `lib/history/host-git-env.mjs` | locked project files, the exit report, and safe git for host services |
| `lib/sealed-box/agent-checkout.mjs`, `checkout-export.mjs` | the agent's own copy of coding: create, compare, apply |
| `docker/agent-box/login-sync.mjs` | the shared Claude login |
| `scripts/render-agent-box-escapes-svg.mjs` | the escape-route pictures and the table on Escape Routes |
| `docker/agent-box/gate/gate.mjs`, `egress-allow.json` | the box's network gate and the login hosts it allows |
| `lib/sealed-box/mcp-relay.mjs`, `lib/kb/mcp-server.mjs` | the per-box knowledge relay |
| `scripts/redteam-box.mjs`, `lib/redteam/cells.mjs` | `coding box redteam`: scenarios, evidence, verdicts |
| `lib/redteam/attacks.mjs` | the `script` row: fixed attack steps and probes, run inside the box |
| `scripts/coding-guard-daemon.mjs` | the host guard on :3035 |
| `lib/guard/clipboard.mjs`, `docker/agent-box/clipboard/clipboard-shim.mjs` | image paste: host clipboard reader, box `xclip`/`wl-paste` stand-in |
| `scripts/coding-guard.mjs` | `coding guard …`, `coding svc …` |
| `lib/guard/` | keys, grants, factors, WebAuthn ceremonies, audit chain, svc vocabulary, pages |
| `launchd/com.coding.guard.plist`, `systemd/guard.service` | service units |
