## Where the card comes from

Each measured call is one row in the token database. Since glass 0.1.16 a row also
records two facts about the call, taken from the request as the agent sent it:

| Fact | How glass decides |
|---|---|
| **Kind** | The request carried tool definitions → **main**. None → **side**. For Claude Code, a tool set without its spawner tool (`Agent` / `Task`) → **subagent**. |
| **Via** | The host the request was forwarded to — `host[:port]` only, never a path, a query or credentials. |

Rows recorded before 0.1.16, and rows that come from an agent's own files rather than from
the wire, show **not recorded** and **—**. glass does not guess them afterwards.

## Reading the card

- **Model** is the model that *answered*, from the response. It is normally the one the
  agent asked for. When the agent talks to an LLM proxy that picks the model itself, the
  answering model can differ from the request. The card shows what was actually used.
- **Answered by** is the account. For calls through such a proxy it is the account the proxy
  names in its response (`x-llm-provider`), not the proxy's own name. For Claude Code,
  **Claude subscription** is a sign-in with a Claude plan (Max or Pro — the request does
  not say which) and **Anthropic API (metered)** is an API key. glass tells them apart by
  which header carries the login, never by reading it. Before glass 0.1.26 both were
  recorded the same way and show as Claude subscription.
- Side calls are usually cheap but frequent: titles, summaries, prompt checks on a small
  model. The headline's share of tokens tells you whether they matter in a session.
- **Newest calls, one by one** lists the last 200 calls of the session with their kind and
  latency. Side calls are greyed out.

## Reading the flow

The **Flow** card on the Models tab draws the same rows as the table, in three columns:

| Column | Node | Number on the node |
|---|---|---|
| **Agents** — who asked | one per agent; **no session** (grey, listed last) = calls glass measured but could not tie to a session — not an agent (see below); with coding installed, each of coding's background jobs under its process name (see below) | tokens, calls |
| **Models** — what the agent chose | one per model, split into loop and side calls | — |
| **Accounts** — who answered | one per account, with the hosts its calls went to | tokens |

- **Thickness** is tokens (square-root scale, so a small agent stays visible next to a large one).
- **Colour** is the account that answered; **dashed** edges are side calls.
- Hovering an agent lights the models it used and those models' paths to the account that
  answered it. A model shared by several agents shows its *total* on the right-hand edge;
  the per-agent split is in the table.
- Accounts are merged by who answered, not by spelling: `github-copilot` and `gh-copilot`
  rows are one Copilot node.
- **Nothing answered** (red) collects the calls a router could not get answered anywhere:
  it walked its whole fallback chain and every account failed. The router records such a
  call under the last account it tried, but that account did not answer it, and no tokens
  were billed. The Routing tab lists each one as **Failed**, with its trail.
- One machine is one account node. Your [offload](offload.md) endpoint's node also takes
  the calls another router — coding's LLM proxy, say — sent to the same host under its own
  name, and every call under that name, even from before the host's address changed. Its
  subtitle then counts calls by sender (`1952 by lab-proxy · 1 by glass`); the switch moves
  glass's own calls only.

coding's dashboard has a flow with the same left and right columns and a decision column in
the middle — the router choosing an account per call. glass has no router, so the middle
column is the models the agent itself picked.

## Offloaded calls

With [offload](offload.md) on, calls your endpoint answered appear with its name as the
account and its model in the model column; the flow draws them in green to the endpoint's
node. A call the endpoint could not answer in time is a row of the agent's own provider —
the attempt is on the row (`attempt_trail`), not a node of its own.

## Calls without a session

Below the session table, glass counts the calls it measured but could not bind to a
session. That happens when an intercepted request names no session and more than one
intercepting session is open. glass never guesses which session such a call belongs to.
These calls count in **Token Usage** but not in any session row; on the Models tab their
agent shows as **no session**.

When coding is installed on the same machine, glass also shows coding's figures. coding's
background jobs (knowledge consolidation, observation writing, titles …) call its proxy
without an agent but name the job they belong to. The Models tab shows each of them under
that name — for example `consolidator-mentions` — instead of under **no session**.

In the flow, coding agents and background services have their own faint card colour.
The services start folded into one **N background services** node; click it to show
each one, and click its header to fold them again. **Order agents** above the flow puts
the agents first and the services below (*by class*) or orders both by tokens (*by
contribution*). Both choices are remembered in this browser.

The models column is grouped by vendor — Anthropic, OpenAI, open-weight (Qwen, Llama,
gpt-oss …), Google, others — each with a faint colour of its own, listed in the legend.
A vendor with more than one model starts folded into one **Vendor · N models** node;
click it to show the models, and click its header to fold them again. Which vendors are
open is remembered in this browser too.

## Why glass does not route

coding, the project glass is extracted from, has a router that moves calls between accounts
and to local models. glass leaves that out on purpose: the agent keeps its own login, model
catalogue and routing, and glass only measures. The one exception is opt-in and yours to
switch: [offload](offload.md) of easy calls to an endpoint you name — never to an account
glass picks.

## Reading it programmatically

```bash
curl -s 'http://127.0.0.1:12445/api/models?hours=24'      # 0 = all time
curl -s http://127.0.0.1:12445/api/experiments/runs/<session id>/models
curl -s http://127.0.0.1:12445/api/calls/unbound
```

The first returns `groups` for all sessions (agent × model × account × host × kind, with
sessions, calls and token sums). The second returns one session's `groups` and `calls` (the
newest 200, newest first). The third returns `calls`, `tokens`, `first` and
`last` for the unbound calls.
