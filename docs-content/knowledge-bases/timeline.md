# Knowledge Timeline

The timeline shows the coding knowledge base in 3D, in the order it was learned: every
observation, digest and insight is a card at its own date, and curved arrows show what each
digest and insight was built from.

=== "⚡ Quick (~3 min)"

    ## The idea

    Knowledge in coding is built in three steps. An agent's session leaves **observations**
    (what was asked, done and found). Several observations are summarised into a **digest**,
    and digests are consolidated into **insights**, the reusable knowledge that gets injected
    into later sessions. The timeline lays these out along one time axis, so you can see when
    something was learned and follow an insight back to the work it came from.

    ![The timeline: observations, digests and insights at their dates, linked by arrows](../images/timeline-light.png)

    ## Opening it

    | | |
    |---|---|
    | From the dashboard | the card-stack icon at the top right of the nav bar, or **Open in timeline** on the Observations, Digests and Insights pages and on each card |
    | Directly | [localhost:3001/?source=dolt](http://localhost:3001/?source=dolt) |
    | At one card | `localhost:3001/?source=dolt&focus=<id>` |

    The timeline is a separate app ([fwornle/timeline](https://github.com/fwornle/timeline)),
    not part of the dashboard container. Start it in its checkout with `npm run dev`.

    ## Reading it

    | Card | Colour | Placed at |
    |---|---|---|
    | Observation | green | when it was recorded |
    | Digest | violet | the end of the work it summarises (its latest observation) |
    | Insight | amber | when it was written |
    | Other KB commit | grey, inner lanes | updates and housekeeping that add none of the above |

    Violet arrows run from observations into the digest built from them, amber arrows from
    digests into the insight built from them. The **Current** marker is the playhead: press
    **▶** in the bottom bar and it runs forward through time, and each digest or insight it
    passes briefly lights up its arrows.

    **Click a card** to read it in the sidebar on the left, with what it was built from and
    what was built from it. Click one of those to jump to that card.

    ![A digest opened: its summary, the observations it was built from and the insight that used it](../images/timeline-digest.png)

    **📚 Full** covers the controls, the metrics strip, loading and how it gets its data.

=== "📚 Full"

    --8<-- "_tiers/knowledge-bases/timeline.deep.md"
