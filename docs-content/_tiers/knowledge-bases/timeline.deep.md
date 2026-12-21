## What is on the axis

The axis runs from the oldest knowledge to today. In the default view it goes from the top left
(earlier) towards you at the bottom right (later), with the camera on the left of the axis. Every
card sits at its own date, not at the date of the commit that stored it, so knowledge imported in
bulk still lands where it was learned.

| Card | Lane | Date used |
|---|---|---|
| **Observation** (green) | outer lane on one side of the axis | when it was recorded |
| **Digest** (violet) | outer lane on the other side | the end of the work it summarises: its latest source observation. The sidebar shows both, e.g. *Work ended 3:31 PM · digest written 5:37 PM* |
| **Insight** (amber) | beyond the digests | when it was written |
| **KB commit** | inner lanes, alternating | the commit date; only commits that add no observation, digest or insight (updates, merges, housekeeping) |

Observations and digests sit on opposite sides, so every observation → digest arrow crosses
the axis the same way. Insights sit beyond the digests, so a digest → insight arrow continues
outward.

![The same view in dark mode](../images/timeline-dark.png)

## Arrows

- **Violet**: observation → the digest built from it.
- **Amber**: digest → the insight built from it.

An arrow is drawn for every pair whose two cards are both on screen. A line running off screen
would not show where it goes, so links to cards outside the rendered stretch are listed in the
sidebar instead. Arrows fade towards both ends of the rendered stretch, as the cards do. The
arrows of the selected or hovered card are drawn stronger.

During playback, each digest or insight the **Current** marker passes lights up its incoming
arrows, which fade back to normal within three seconds. Several can glow at once.

The arrows come from the store's lineage edges: `derivedFrom` (digest → observation) and
`synthesizedFrom` (insight → digest). An insight without such edges shows *No recorded
sources* and has no arrows. Roughly half of the insights are in that state: their digest lists
were never stored, so there is nothing to draw them from.

## The sidebar

Clicking a card selects it and opens its details on the left. The camera does not move, so the
card stays under the pointer. The 3D view is always shifted right by a quarter of the sidebar's
width, whether the sidebar is open or not, so opening and closing it moves nothing and the cards
clear the sidebar.

| Card | The sidebar shows |
|---|---|
| Observation | Intent, Approach, Artifacts and Result; agent, project and quality; **Digested into** |
| Digest | the summary; **Built from observations**; **Used by insights** |
| Insight | Purpose, Architecture, Key Files, Usage and Troubleshooting; **Built from digests** |

![An insight opened, with the digests it was built from](../images/timeline-insight.png)

Click an entry under *Built from*, *Digested into* or *Used by* to jump to that card: the
marker and camera move there, playback pauses and its details open. **Esc** closes the sidebar.

## Controls

**Top bar**, left to right:

| Button | Does |
|---|---|
| ↻ | reload the history |
| ⚠ | hard reload (also clears the timeline server's cache) |
| 📄 | logging configuration |
| ◐ / ☾ / ☀ | theme: steps through System → Dark → Light. System follows the operating system as it changes |
| ⚙ | settings. On the knowledge base the source is fixed (`dolt://knowledge`), so there is nothing to enter |

**Bottom bar**: the card count (labelled *commits*), the date at the **Current** marker, then
*View all*, *Focus on current position*, *Reset*, the playback **Speed**, **▶/⏸**, drone
camera, debug overlay and the camera details. Drag on the canvas to orbit, scroll to zoom, and
drag the marker along the axis to move through time.

## Metrics strip

Move the pointer to the top of the view and the strip above the 3D view opens. On the knowledge
base it plots the knowledge rather than code: **Knowledge** is the cumulative number of
observations, digests and insights, **Per interval** the new ones per interval, and **Other
commits** the KB commits that add none of them. The header gives both counts at the **Current**
marker. Weekends are shaded and public holidays hatched; the legend buttons hide or show a
series.

![The metrics strip opened above the 3D view](../images/timeline-metrics.png)

## Links from elsewhere

| Parameter | Effect |
|---|---|
| `?source=dolt` | show the knowledge base (without it the app shows a git repository) |
| `&focus=<id>` | open at that card: jump there, pause playback and open its details. A digest's legacy id works too, since obs-api resolves it. Removed from the URL afterwards |
| `&theme=light\|dark\|system` | adopt that theme as the saved setting, then removed from the URL. The dashboard's links pass the dashboard's theme |

The dashboard's card-stack icon opens the timeline at today. **Open in timeline** on the
Observations, Digests and Insights pages and on each card opens it at that card.

## How it gets its data

```mermaid
graph TD
    A[Dolt sql-server :3850] --> B[obs-api :12436<br/>/history/*]
    B --> C[timeline dev server :3001<br/>proxies /history]
    F[timeline server :3040<br/>calendar, git/spec] --> C
    C --> D[DoltRepositoryService]
    D --> E[3D cards, arrows, sidebar]
```

The timeline never opens the database itself. obs-api owns the connection
(`lib/kb/history-routes.mjs`), and the timeline is a thin client to it:

| Route | Returns |
|---|---|
| `GET /history/knowledge` | every observation, digest and insight at its own date, with the ids it was built from (~20,700 rows, a few MB) |
| `GET /history/events?limit=&offset=` | KB commits newest first, with per-commit entity counts, up to 500 a page |
| `GET /history/entity/:id` | one item in full, plus what was built from it; also resolves legacy ids |
| `GET /history/commit/:hash` | one commit's entity diff, sanitised: descriptions capped, no raw messages, no embeddings |

**Loading.** The knowledge items come first, in about 4 seconds, and the cards appear as soon
as they arrive. The KB commits (about ten pages) load behind them in parallel and are merged in
after 20–30 seconds; until then the count in the bottom bar is lower. A reload cancels a load
still in progress instead of queuing behind it, so the cards are back in about 5–7 seconds
either way.

## Running it

```bash
cd ~/Agentic/timeline
npm run dev          # app on :3001, timeline server on :3040
```

It needs obs-api running (`launchctl kickstart -k gui/$(id -u)/com.coding.obs-api` restarts
it). The timeline server's default port is 3040, because 3030–3033 belong to
coding-services; `TIMELINE_API_PORT` overrides it, and `OBS_API_URL` points `/history` at
another obs-api.
