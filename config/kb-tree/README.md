# Key-insight trees

One file per project. Each node is one **key insight**: how that subsystem works
now, rewritten in place as the code changes. Topic insights, incidents and
release notes are its evidence, not separate knowledge.

- `maxNodes` caps a project's tree (75 for `coding`). New nodes are proposed and
  held for review; synthesis never creates one on its own.
- `match` assigns existing insights by title, first match wins in file order.
  It is the bootstrap; the build checks each assignment against content.
- `_cross.yaml` holds rules every other project shares: knowledge about the
  coding tooling used inside a repo (LSL, status line, glass, gsd-browser) is
  filed under coding's nodes.
- glass has no tree of its own: it is built from `coding/glass/`, so its
  knowledge lives under coding's Glass nodes.

Only coding's tree lives here. Other projects' trees, rules that name other
repos, and personal flags stay on the machine in `~/.coding/kb-tree/`, so this
repo never lists what else a developer works on.
