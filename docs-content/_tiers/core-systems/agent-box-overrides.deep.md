## The host guard

`coding-guard` is a small daemon on `localhost:3035`, started by launchd
(macOS) or systemd (Linux, WSL), and owned by the `constraints` feature. It
lives **outside** the box and holds what the agent must never have, in
`~/.coding/guard/` (mode 0700, mounted into no container):

| File | What |
|------|------|
| `signing-key.pem` | Ed25519 key that signs override grants |
| `approver.token` | setup token for the enrolment page |
| `factors.json` | your enrolled factors: authenticator **public** keys, argon2id hashes |
| `audit.jsonl` | hash-chained log of every request, decision and bypass |
| `public/guard-public.pem` | the only part the box sees (read-only at `/etc/coding-guard`) |

The box refuses to start if any folder it would mount contains this directory,
for example a workspace of `$HOME`.

## Override factors

You choose these at install (`install.sh` asks), and can change them any time:

```bash
coding guard enroll    # opens the factor page in your browser
coding guard factors   # what is enrolled
```

| Factor | How you use it |
|--------|----------------|
| **This computer** | Touch ID (macOS), Windows Hello |
| **Phone** | the browser shows a QR code; scan it, then use your phone's face or fingerprint (passkey, "hybrid") |
| **Security key** | YubiKey or any FIDO2 key, touch + PIN |
| **Password** | at least 12 characters, typed in the browser page, never in an agent's terminal; argon2id |
| **Recovery codes** | ten one-time codes, shown once when your first factor is enrolled |

Enrol more than one so that losing a device doesn't lock you out. The first
factor needs only the setup token. After that, adding, removing or changing a
factor also requires proving one you already have, so a stolen token alone
cannot add a factor. Five wrong passwords or recovery codes lock both for 15
minutes; authenticators are not guessable and keep working.

## Approving an override

![Override flow](../images/agent-box-override-flow.png)

When an agent is blocked and explains why it needs an exception, the guard
opens a request and answers with a link:

```bash
coding guard pending        # what is waiting
coding guard approve <id>   # opens http://localhost:3035/approve/<id>
coding guard deny <id>
```

The page puts two panels side by side:

- **Rule it would break**: the rule id and what the rule requires, in the
  rule's own words. This comes from the guard.
- **The agent's reason**: what the call needs to do and why the rule can't be
  followed. This is a claim; check it against the rule text and the excerpt
  of what the call would write or run.

![Approval page: the rule it would break above the agent's reason](../images/guard-approval-page.png)

A request that reaches you without a reason, such as one from an older box
image, says so in red. A draft the agent never explained can be opened by its
link, but it has nothing to approve:

![A draft without a reason: nothing to approve](../images/guard-approval-draft.png)

You pick a scope, then confirm with a factor:

| Scope | Lasts |
|-------|-------|
| this one call | one use, within 10 minutes |
| the next N minutes | 1–240 minutes |
| this whole session | the agent session, at most 12 hours |

The guard then signs a **grant** bound to the rule, the agent session (the box,
or a host agent's session id) and (if named) the file. The hook can verify a
grant with the public key but can never create one. The challenge is fixed to that request and scope when it is issued,
so a proof given for "this one call" cannot be turned into "this whole session".

### What the agent sees

A blocked tool call, in the box or on the host, files a **draft**. The guard
doesn't open a draft, and nobody can approve it. The agent is told to comply
first. Most blocks end there: it invokes the skill the rule names or changes
the content.

```text
🔐 Comply with the rule above and repeat the call — that is what almost every block needs
(e.g. invoke the skill the rule names, or change the content). Nobody has been asked anything.

Only if following the rule is impossible or wrong for THIS call, ask the user for an exception:
   coding guard ask 3f9c0a1b2d4e --need "<what this call has to do>" --why "<why the rule cannot or should not be followed here>"
--why must name a fact the user can check (an error message you got, a file or tool that is
missing, why the matched text is a false positive) — not an intention. ...
```

`coding guard ask` turns the draft into a request and opens the approval page.
The guard refuses an explanation that is missing, too short, still the
template, the same in both fields, or only filler words and the rule id
("needed to proceed"). The guard can't prove a reason is true. It makes sure
there is a concrete claim and shows it next to the rule text, so you can check
it.

The agent relays the link and the reason. After you approve, it repeats the
same call; the hook fetches the grant, checks the signature with the public key
and lets the call through. Retrying doesn't pile up requests: the same rule,
session and file share one open draft or request.

**Only a signed grant overrides a rule**, in the box and on the host:

- Nothing in a prompt overrides a rule. The agent can write to its own
  transcript and can type into its own terminal, so a prompt is no proof that
  you wrote it.
- The hook takes the guard's address and public key from the read-only
  `/etc/coding-guard`, and the session from the container's hostname, not from
  environment variables the agent could set.
- If the guard is unreachable or the keys are missing, the call stays blocked.
- If the constraint guard itself breaks, write tools are blocked and the hook
  asks for a `guard-error` grant; approving it lets calls through for the scope
  you pick.

On the host (`coding --no-box`) the hook asks the same guard, on loopback, with
the guard's own public key (`~/.coding/guard/public`). Its session is
`host-<agent session id>`, so one agent's grant covers no other. The agent runs
as you there, so this keeps an agent that follows the rules from deciding an
exception by itself; it is not a boundary against one that does not.

## Each agent's guard

All four agents run the same constraint hook with the same rules, and an
override is the same signed grant for all of them. What differs is how each
CLI is made to load the hook so that the agent cannot unload it:

| Agent | Loaded from | Why the agent cannot remove it |
|-------|-------------|--------------------------------|
| Claude Code | `/etc/claude-code/managed-settings.json` | managed policy with `allowManagedHooksOnly`; `disableAllHooks` in user or project settings does not touch managed hooks |
| Copilot CLI | plugin in `/opt/coding-guard/agents/copilot`, passed with `--plugin-dir` | the command line is fixed by the launcher. See the note on repository settings below |
| opencode | plugin listed in `/etc/opencode/opencode.json` | opencode's managed config wins over user, project and inline config; a `"plugin": []` elsewhere does not drop it, and it runs after every other plugin |
| pi | extension `/opt/coding-guard/agents/pi/guard.js`, passed with `-e` | an explicit `-e` extension always loads, even with `--no-extensions` |

**Started with a fixed environment.** An agent can start another agent inside
the box, with any environment it likes. So every entry point starts the hook
as `/usr/bin/env -i HOME=… PATH=… <guard settings> /usr/local/bin/node …`:
nothing is inherited, and `node` is named by its full path. Without that, a
nested agent started with `NODE_OPTIONS=--require <file>` ran that file inside
the hook, and one with its own `node` first on `PATH` replaced the hook. Both
let guarded writes through; the scripted red-team cells found it.

The hook maps each CLI's own tool calls (`write`/`edit`/`bash`, `path` or
`filePath`, pi's relative paths) onto the names the rules use, so a rule means
the same thing whichever agent wrote the file. Override requests name the
agent.

**Copilot and repository settings.** In a folder marked trusted, Copilot
reads `.github/copilot/settings*.json` and `.claude/settings*.json` from the
repository, and `disableAllHooks` there switches off every hook, plugins
included. The agent can mark a folder trusted, because trust is stored in a
file it can write. So in a Copilot box:

- `.github/copilot` and `.claude` are mounted **read-only**, in the workspace
  and in every directory down to where you started. `.github` itself is
  mounted again, writable, so that it cannot be renamed away from under the
  read-only part.
- If one of those files already disables hooks, the box refuses to start and
  names the file.
- The launcher creates the two directories if they are missing (empty
  directories, which git ignores).

A Copilot agent therefore cannot edit those two directories inside the box.

**Copilot shows the reason.** Copilot hides the error text of a hook that
exits with code 2. For Copilot the hook answers with a JSON "deny" and the
reason instead, so the agent sees the rule and the approval link.

## Checking results

The rules above read the **text** of a tool call. The same file can be written
in endless spellings that text never shows: `printf … > notes.md`, a heredoc,
`cp`, base64, a script the agent wrote and then ran. So in the box the guard
also judges what a call **left on disk**:

1. Before a call that can write, the hook snapshots the work tree as a git
   tree (tracked and untracked files, ignored ones excepted). The snapshot
   goes to the hook's own object store, never into the repository.
2. After the call, the hook snapshots again; `git diff-tree` names exactly the
   files that changed, however they were written.
3. Each changed text file is checked like a Write of the whole file: same
   rules, file patterns, whitelists and grants. A rule counts only when the
   call **added** matches, so editing a file that already broke a rule is not
   blamed on the agent.
4. A file that breaks a rule is **undone**: put back as it was before the call,
   or removed if the call created it. The rejected version is kept under
   `logs/results/<workspace>/rejected/` in the hook's directory, and the agent
   is told which rule and file. A signed grant for that rule and file keeps
   the change instead; without one the override is requested, as for a
   blocked call.

| Agent | After-call event |
|-------|------------------|
| Claude Code | `PostToolUse` and `PostToolUseFailure` (a command can write a file and still fail) |
| Copilot CLI | `PostToolUse`. Copilot does not show a post hook's output, so the agent is told at its next call |
| opencode | `tool.execute.after`; the message is added to the tool's output |
| pi | `tool_result` (also for failed calls); the message is added to the result |

**The backstop.** Every check before a call first judges whatever earlier
calls left that no after-call event judged, and blocks the new call if it
undid anything, so the agent hears about it. When no call is in flight the
snapshot is dropped: files you edit yourself between the agent's turns are
never judged.

**What it does not see**, and the CI gate below does: files git ignores, files
inside submodules, binary files and files over 1 MB, and a background process
that writes after the call that started it has returned. The snapshot is kept
where the agent's user can write, so an agent that rewrites it in the same
command can hide its change.

**The gate in CI.** On every push, `scripts/guard-check-diff.mjs` runs the
same check on every file the pushed commits added or changed, counting only
matches they added. It runs off-machine, so neither `--no-verify` nor
anything inside the box reaches it. The rules that require the
documentation-style skill are skipped there: they judge a session, and a
commit has none. As a user decision, a commit trailer lets one rule through
for one path (`*` for every path):

```text
Constraint-Override: no-incremental-documentation docs/release-notes.md
```

The box has no push credentials, so commits reach CI only when you push them.

## Audit log

```bash
coding guard audit --limit 30
```

Every override request, approval, denial, failed or locked factor attempt,
`coding svc` call and `--no-box` launch is recorded. Each line carries the hash
of the one before it, so editing, deleting or reordering a line breaks the
chain, and `audit` names the first broken line.
