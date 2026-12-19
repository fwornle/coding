## What is stored

| What | Where (under `~/.glass`) | Kept |
|---|---|---|
| One row per model call: time, agent, model, account, the host it went to, whether it was a main or side call, token counts, latency, session id, project folder name, a short redacted prompt preview | `data/llm-proxy/token-usage.db` | until uninstall |
| Session records: session id, agent, start / end, working directory | `data/measurements/<session>.json` | until uninstall |
| Context captures: per call, the size of each part of the window plus redacted previews (≤ 2 KB each) of system prompt, tool descriptions and messages | `data/measurements/<session>/context-turns.jsonl`, `data/llm-proxy/context-breakdown/` | 7 days |
| glass's CA certificate and private key | `ca/` | until uninstall |
| Daemon log (no request content) | `logs/daemon.log` | until uninstall |

Set `GLASS_HOME` to keep it somewhere else. Full request and response bodies are not
stored.

## Redaction

Before anything is written, every string in a capture goes through a set of 27 patterns:
API keys (Anthropic, OpenAI, xAI, Groq, AWS, generic), bearer tokens, JWTs, credentials
in URLs, e-mail addresses and corporate user ids. A match is replaced by a marker such as
`<SECRET_REDACTED>` or `<USER_ID_REDACTED>`.

Redaction is pattern-based: a secret in an unusual format can get through. Do not paste
secrets into prompts.

## Credentials in transit

Your agents' bearer tokens pass through the daemon's memory on the way to the model host.
They are forwarded, never logged and never stored.

## With offload on

Only if you switch [offload](offload.md) on, and only for the agents you tick: an easy call's
request body goes to the endpoint you named, with that endpoint's key — never your agent's
login or headers. Everything else, and any call the endpoint fails, goes where it went before.
The endpoint key is kept in the owner-only `~/.config/llm-offload/.env` — this machine's offload key file, shared with coding — as `OFFLOAD_KEY`, or as `CLUSTER_OPS_KEY` when the endpoint is a gateway of your cluster; no API returns it.

## With job classes on

Only if you switch [job classes](job-classes.md) on: each human turn's prompt, redacted
first, goes to your own GitHub Copilot account to be labelled, with the token of your `gh`
login (read from `gh` when needed, never stored). `glass job-classes measure` sends your
recent prompts from the agents' transcripts the same way, redacted, when you run it. The
label and a 120-character redacted preview are kept in the token DB.

The labels come from the **teacher** model (`claude-sonnet-5`) of that Copilot account; a
share of turns is labelled a second time by the same model, on the same account. Nothing
else is sent: not the agent's answer, not your files.

## Publishing gate counts

Only when you run `glass job-classes publish`, or click **Publish my gate counts** in the
Classes tab, and only with a team's classes joined: glass writes your per-class **counts**
— labelled, checked, agreed, and the confusions between classes — to
`job-classes/gate/<pseudonym>.json` in your clone of the team's repo, commits it under the
pseudonym and pushes it with your own git credentials (`--no-push` only commits). The
pseudonym is a hash of host and user name (plus `glass`, so it differs from coding's on
the same machine), not your name. The file holds the models,
the taxonomy version, the counts and which install published it (`glass`) — never a prompt, a preview or a project name. Which members you leave out of your sums (Team contributions) stays in `~/.glass/job-classes/gate-exclude.json` and is never published.
Nothing is published unless you run it; `glass job-classes leave` stops reading the
team's files, and deleting your file from the repo removes your counts from the pool.

## The interception CA

| | |
|---|---|
| Created | On first use, on your machine, unique per installation |
| Key | RSA 2048, owner-only file permissions on macOS / Linux |
| Validity | CA 10 years; per-host certificates 30 days, kept in memory only |
| Trust | Never added to a system or browser trust store. Only processes glass starts receive `NODE_EXTRA_CA_CERTS` |
| Scope | Decrypts only `copilot-api.*.ghe.com`, `api.githubcopilot.com`, `api.*.githubcopilot.com`, `api.openai.com`, `api.anthropic.com` |
| Removed | With `glass uninstall` |

Tools and MCP servers that an agent starts inherit its environment. Their traffic is still
decrypted only for the five model hosts; everything else is tunnelled untouched.

If your policy does not allow local TLS interception, run `glass <agent> --no-intercept`:
copilot, OpenCode and pi then run without the proxy, and glass reads their own session
files instead (session totals, no per-call detail). Claude Code is measured without
interception in any case.

## The local daemon

The daemon listens on 127.0.0.1 only and is not reachable from the network. Its API has no
authentication: other processes on the same machine can read the usage data (token
counts, redacted previews). On a shared multi-user machine, keep that in mind.

Settings writes (the account selection, sources, offload) are accepted only from the
glass UI: a web page in your browser cannot change them.

Where coding is installed too, the daemon opens coding's token database read-only to add
its figures to the usage views ([Accounts and sources](token-usage.md#accounts-and-sources)).
It never writes to it, and the dialog switches the reading off.

## Removing everything

```sh
glass uninstall      # stops the daemon, deletes ~/.glass
npm rm -g glass
```
